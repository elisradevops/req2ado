"""Grading by the rubric's fixed checks (grading redesign P3, owner request 2026-12-15; model only, owner rule 2026-12-16).

The model answers every check as a yes/no question with a quote, and the category result is passed / applicable checks. A check-graded
item's overall is the plain average of its graded categories; the levels path keeps its own."""

from __future__ import annotations

import json

import httpx

from app.leveling.checks.grading import CategoryCheckSet, grade_item, plan_item
from app.leveling.checks.model import CheckSpec
from app.leveling.score_levels import COMPLETENESS, overall_from_scores
from app.prompts.assembly import block_text
from app.survey.orchestrator_llm_client import OrchestratorLlmClient

ONE_READING = CheckSpec(question="Can it be read only one way?")
SOURCE = CheckSpec(question="Does it refer to its source?")
IDENTIFIER = CheckSpec(question="Does it carry an identifier?")
NO_VAGUE = CheckSpec(question="Is it free of vague words?")
SETS = [
    CategoryCheckSet("Traceable", (SOURCE, IDENTIFIER)),
    CategoryCheckSet("Unambiguous", (NO_VAGUE, ONE_READING)),
    CategoryCheckSet("Clear", (ONE_READING,)),
]
TEXT = "The FCU shall report faults fast."


def test_every_check_is_a_question_and_a_shared_question_is_asked_once() -> None:
    plan = plan_item(SETS)
    assert plan.asked["1.1"] == plan.asked["2.0"]
    assert len(plan.questions) == 4


def test_category_result_is_passed_over_applicable() -> None:
    plan = plan_item(SETS)
    a = {
        plan.asked["0.0"]: {"answer": "no", "quote": ""},
        plan.asked["0.1"]: {"answer": "yes", "quote": "FCU"},
        plan.asked["1.0"]: {"answer": "no", "quote": "fast"},
        plan.asked["1.1"]: {"answer": "yes", "quote": "invented words"},
    }
    grade = grade_item(SETS, plan, a, TEXT)

    # The "yes" to "read only one way" quotes words the item does not contain: uncertain, so Clear is not judged.
    assert grade.category_scores == {"Traceable": 50, "Unambiguous": 0}
    assert grade.category_status == {"Clear": "insufficient_evidence"}
    assert grade.issues == set()
    by_question = {(c.category, c.question): c for c in grade.checks}
    assert by_question[("Unambiguous", NO_VAGUE.question)].evidence == "fast"
    assert by_question[("Clear", ONE_READING.question)].evidence == ""  # a quote the item does not contain is dropped


def test_not_applicable_and_uncertain_answers_are_outside_the_result_and_shown() -> None:
    sets = [CategoryCheckSet("Clear", (ONE_READING,)), CategoryCheckSet("Other", (CheckSpec(question="Q?"),))]
    plan = plan_item(sets)
    grade = grade_item(sets, plan, {plan.asked["0.0"]: {"answer": "not_applicable", "quote": ""}, plan.asked["1.0"]: {"answer": "uncertain", "quote": ""}})
    assert grade.category_scores == {}
    assert grade.category_status == {"Clear": "not_applicable", "Other": "insufficient_evidence"}


def test_an_unanswered_category_is_not_assessed() -> None:
    sets = [CategoryCheckSet("Clear", (ONE_READING,))]
    grade = grade_item(sets, plan_item(sets), None)
    assert grade.category_scores == {} and grade.category_status == {}
    assert grade.checks[0].verdict == "unanswered"


def test_the_levels_path_keeps_its_overall_number() -> None:
    assert overall_from_scores({"Traceable": 50, "Unambiguous": 100, COMPLETENESS: 100}) == 75


def _client(handler) -> OrchestratorLlmClient:
    client = OrchestratorLlmClient(base_url="http://orchestrator.internal", bearer_token="test-bearer")
    client._transport = httpx.MockTransport(handler)
    return client


def test_a_rubric_with_checks_grades_its_categories_by_them_and_the_levels_judge_only_completeness() -> None:
    sent: dict[str, list] = {"levels": [], "checks": []}

    def handler(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        payload = json.loads(block_text(messages[1]["content"]))
        if 'yes/no "questions"' in messages[0]["content"]:
            sent["checks"].append(payload)
            answers = {
                node_id: {
                    "answers": [
                        {"id": qid, "answer": "no" if "identifier" in q else "yes", "quote": "report faults"}
                        for qid, q in item["questions"].items()
                    ]
                }
                for node_id, item in payload.items()
            }
            return httpx.Response(200, json={"content": json.dumps(answers)})
        sent["levels"].append(json.loads(block_text(messages[1]["content"], "category_names")))
        return httpx.Response(200, json={"content": json.dumps({k: {"levels": [4], "findings": []} for k in payload})})

    client = _client(handler)
    client.category_checks = SETS[:2]
    result = client.score_requirements_for_document({"n0": TEXT}, category_checklist=["Traceable", "Unambiguous"])

    assert sent["levels"] == [[COMPLETENESS]]
    assert len(sent["checks"]) == 1
    entry = result["n0"]
    assert entry["categoryScores"] == {"Traceable": 50, "Unambiguous": 100, COMPLETENESS: 100}
    assert "categoryWeights" not in entry
    assert entry["score"] == 75  # the plain average of its graded categories: (50 + 100) / 2
    assert entry["failedCategories"] == ["Traceable"]
    assert {c["category"] for c in entry["checks"]} == {"Traceable", "Unambiguous"}


def test_a_rubric_whose_checks_do_not_cover_the_list_is_judged_by_levels_as_before() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        messages = json.loads(request.content)["messages"]
        calls.append("checks" if 'yes/no "questions"' in messages[0]["content"] else "levels")
        payload = json.loads(block_text(messages[1]["content"]))
        return httpx.Response(200, json={"content": json.dumps({k: {"levels": [4, 4, 4], "findings": []} for k in payload})})

    client = _client(handler)
    client.category_checks = SETS[:1]
    result = client.score_requirements_for_document({"n0": TEXT}, category_checklist=["Traceable", "Unambiguous"])

    assert "checks" not in calls
    assert "checks" not in result["n0"]


def test_the_scoring_step_stores_each_check_result_and_the_failed_categories_and_passes_the_items_relatives() -> None:
    from app.leveling.scoring import _apply_quality_scores
    from tests.test_scoring import _requirement_node

    seen: dict = {}

    class _ChecksClient:
        category_checks = SETS[:2]

        def score_requirements_for_document(self, descriptions, criteria=None, kb=None, checklist=None, user_id=None, item_relatives=None):
            seen["relatives"] = item_relatives
            entry = {
                "score": 75,
                "issues": [],
                "categoryScores": {"Traceable": 50, "Unambiguous": 100, COMPLETENESS: 100},
                "failedCategories": ["Traceable"],
                "checks": [{"category": "Traceable", "kind": "judgment", "question": "q", "verdict": "pass", "evidence": "SRS-7"}],
                "confidence": "high",
            }
            return {node_id: dict(entry) for node_id in descriptions}

    node = _requirement_node("a", TEXT)
    warnings: list = []
    _apply_quality_scores([node], _ChecksClient(), warnings, "", category_checklist=["Traceable", "Unambiguous"])

    assert seen["relatives"]["a"] == {"parents": [], "children": []}  # no tree given: empty lists
    assert node.quality_score == 75 and node.quality_category_weights is None  # the client's average, not recomputed
    assert node.quality_failed_categories == ["Traceable"]
    assert node.quality_checks[0]["evidence"] == "SRS-7"
    # Graded, not missing: no "returned no valid score" warning for a check-graded item.
    assert not [w for w in warnings if w.kind == "scoring_missing"]


def test_a_client_that_does_not_grade_by_checks_is_called_exactly_as_before() -> None:
    from app.leveling.scoring import _apply_quality_scores
    from tests.test_scoring import _requirement_node

    class _PlainClient:
        def score_requirements_for_document(self, descriptions, criteria=None, kb=None, checklist=None, user_id=None):
            return {node_id: {"score": 50, "issues": [], "categoryScores": {"clarity": 50}, "confidence": "high"} for node_id in descriptions}

    node = _requirement_node("a", TEXT)
    _apply_quality_scores([node], _PlainClient(), [], "")
    assert node.quality_score == 50 and node.quality_checks is None and node.quality_category_weights is None


def test_a_rescore_returns_the_check_results_and_failed_categories_beside_the_five_values() -> None:
    from app.leveling.scoring import score_single_requirement_text

    class _Client:
        def score_requirements_for_document(self, descriptions, criteria=None, kb=None, checklist=None, user_id=None, **_):
            return {
                k: {
                    "score": 50,
                    "issues": [],
                    "categoryScores": {"Traceable": 50},
                    "failedCategories": ["Traceable"],
                    "checks": [{"category": "Traceable", "verdict": "fail"}],
                    "confidence": "high",
                }
                for k in descriptions
            }

    scored = score_single_requirement_text(TEXT, _Client(), None, None, None)
    score, _issues, _scores, _confidence, _status = scored
    assert score == 50
    assert scored.checks == [{"category": "Traceable", "verdict": "fail"}]
    assert scored.failed_categories == ["Traceable"]
    assert scored.weights is None
